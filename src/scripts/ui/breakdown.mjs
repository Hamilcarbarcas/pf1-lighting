import { t } from "../i18n.mjs";
import { effectLabels } from "../model/companion.mjs";
import { explain } from "../model/explanation.mjs";
import { tierLabel } from "../model/tiers.mjs";

const label = (key, data) => t("Breakdown." + key, data);
const tokens = () => canvas.tokens.placeables.filter(token => !token.isPreview && !token.destroyed);

function add(parent, tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  parent.append(node);
  return node;
}

function display(panel, report) {
  const title = key => add(panel, "h3", label(key));
  const note = key => add(panel, "p", label(key), "hint");
  function row(name, details, id) {
    const entry = add(panel, "div", null, "entry");
    const left = add(entry, "div");
    add(left, "strong", name);
    if (id) add(left, "small", id);
    add(entry, "div", details.filter(Boolean).join(" · "));
  }
  const change = r => tierLabel(r.before) + " → " + tierLabel(r.after);
  const summary = add(panel, "div", label("Physical"), "result");
  add(summary, "strong", tierLabel(report.physical));
  note("Hint");
  title("Ambient");
  row(label("Scene"), [tierLabel(report.scene)]);
  for (const area of report.areas) {
    const mode = t("Behavior.GlobalIllumination.Mode." + area.mode);
    row(area.derived ? label("Spill") : area.name, [mode + " " + tierLabel(area.tier), change(area)]);
  }
  if (!report.global) note("GlobalOff");
  else if (report.blockedAmbient) note("GlobalBlocked");

  for (const [key, entries] of [["Darkness", report.darkness], ["Lights", report.lights]]) {
    if (!entries.length) continue;
    title(key);
    if (key === "Darkness" && report.daylight) note("Daylight");
    if (key === "Darkness" && report.ordinaryDaylight) note("Ordinary");
    for (const e of entries) {
      row(e.name || t("Presets.Custom"), [
        e.level > 0 && label("Level", { level: e.level }),
        e.id === report.blocker?.id && label("Blocker"),
        e.restored && label("Restored"),
        e.penetrates && label("Penetrates"),
        e.tier != null && tierLabel(e.tier),
        e.cap != null && label("Band", { steps: e.steps, cap: tierLabel(e.cap) }),
        label(e.reason),
        e.before != null && change(e),
      ], e.id);
    }
  }
  if (!report.lights.length && !report.darkness.length) note("None");
  if (!report.groups.length) return;
  title("Groups");
  row(label("FixedBase"), [tierLabel(report.fixed)]);
  for (const g of report.groups) {
    row(label("Group", { cap: tierLabel(g.cap), steps: g.steps }),
      [label("Without", { tier: tierLabel(g.without) })]);
  }
  note("GroupNote");
}

class Breakdown extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "pf1-lighting-breakdown", classes: ["pf1-lighting-breakdown"],
    window: { title: "PF1LIGHTING.Breakdown.Title", icon: "fa-solid fa-list-ul", resizable: true },
    position: { width: 520, height: 640 },
  };

  async _renderHTML() {
    const root = document.createElement("section");
    if (!game.user.isGM || !canvas.ready) return root;
    const scene = canvas.scene;
    const bar = add(root, "div", null, "location");
    const select = add(add(bar, "label", label("Target")), "select");
    select.add(new Option(label("Point"), ""));
    for (const token of tokens()) select.add(new Option(token.name + " (" + token.id + ")", token.id));
    const selected = canvas.tokens.controlled[0];
    if (selected) select.value = selected.id;
    const run = add(bar, "button", label("Run"));
    run.type = "button";
    const coords = add(root, "div", null, "location");
    const inputs = ["X", "Y", "Elevation"].map(key => {
      const input = add(add(coords, "label", label(key)), "input");
      input.type = "number";
      input.step = "any";
      return input;
    });
    const panel = add(root, "div");
    panel.setAttribute("aria-live", "polite");
    const target = () => tokens().find(token => token.id === select.value);
    function updateLocation() {
      const token = target();
      coords.hidden = !!select.value;
      if (token) {
        inputs[0].value = token.center.x;
        inputs[1].value = token.center.y;
        inputs[2].value = token.document.elevation ?? 0;
      }
    }
    inputs[2].value = canvas.level?.elevation?.base ?? 0;
    updateLocation();
    select.addEventListener("change", updateLocation);
    root.addEventListener("input", () => panel.replaceChildren());
    run.addEventListener("click", () => {
      panel.replaceChildren();
      if (!game.user.isGM || !canvas.ready || canvas.scene !== scene) return;
      const token = target();
      const [x, y, elevation] = inputs.map(input => input.valueAsNumber);
      const point = select.value
        ? token && { x: token.center.x, y: token.center.y, elevation: token.document.elevation }
        : { x, y, elevation };
      try {
        const report = explain(point, effectLabels());
        if (report) display(panel, report);
        else add(panel, "p", label("Invalid"));
      } catch (error) {
        console.error("pf1-lighting | Lighting inspection failed", error);
        add(panel, "p", label("Unavailable"));
      }
    });
    return root;
  }

  _replaceHTML(content, container) {
    container.replaceChildren(content);
  }
}

export function registerSceneControls() {
  let instance;
  Hooks.on("canvasTearDown", () => {
    instance?.close();
    instance = null;
  });
  Hooks.on("getSceneControlButtons", controls => {
    if (!game.user.isGM) return;
    const button = {
      name: "pf1ExplainLighting", order: 6.7, title: "PF1LIGHTING.Breakdown.Title",
      icon: "fa-solid fa-list-ul", button: true,
      onChange() {
        if (!game.user.isGM || !canvas.ready) return;
        instance ??= new Breakdown();
        return instance.rendered ? instance.close() : instance.render({ force: true });
      },
    };
    for (const layer of [controls.tokens, controls.lighting]) {
      if (layer?.tools) layer.tools.pf1ExplainLighting = { ...button };
    }
  });
}
