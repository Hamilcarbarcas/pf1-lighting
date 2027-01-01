import { t } from "../i18n.mjs";
import { tierLabel } from "../model/tiers.mjs";
import { inspect } from "../vision/inspect.mjs";

const label = key => t("TestVision." + key);
const answer = value => label(value === true ? "Yes" : value === false ? "No" : "Unavailable");
const tier = value => value === null ? label("Unavailable") : tierLabel(value);
const tokens = () => (canvas.tokens?.placeables ?? []).filter(token => !token.isPreview && !token.destroyed);

function element(tag, content, parent) {
  const node = document.createElement(tag);
  if (content != null) node.textContent = content;
  parent.append(node);
  return node;
}

function display(panel, report, isPoint) {
  panel.replaceChildren();
  if (!report) return element("p", label("Invalid"), panel);
  const table = element("table", null, panel);
  function line(name, value) {
    const row = element("tr", null, table);
    element("th", name, row);
    element("td", value, row);
  }
  const units = canvas.scene.grid.units ?? "";
  line(label("Distance"), Number.isFinite(report.distance)
    ? `${+report.distance.toFixed(2)} ${units}` : label("Unavailable"));
  for (const key of ["Ambient", "Physical", "Perceived"]) line(label(key), tier(report[key.toLowerCase()]));
  for (const key of ["Wall", "Blocked", "Blinded", "Sight", "Other"]) line(label(key), answer(report[key.toLowerCase()]));
  for (const mode of report.modes) {
    const name = game.i18n.has(mode.name) ? game.i18n.localize(mode.name) : mode.name;
    line(`${name} (${label(mode.kind)})`, answer(mode.success));
  }
  if (report.lightMismatch) element("p", label("LightMismatch"), panel);
  if (isPoint) element("p", label("PointHint"), panel);
  element("p", label("Limits"), panel);
}

class TestVision extends foundry.applications.api.ApplicationV2 {
  static DEFAULT_OPTIONS = {
    id: "pf1-lighting-test-vision", classes: ["pf1-lighting", "test-vision"],
    window: { title: "PF1LIGHTING.TestVision.Title", icon: "fa-solid fa-eye", resizable: true },
    // Reserve the report area before Foundry centers the window. An auto-sized
    // result grows below the viewport when the initial picker is short.
    position: { width: 490, height: 690 },
  };

  async _renderHTML() {
    const root = document.createElement("section");
    if (!game.user.isGM || !canvas.ready) return root;
    const scene = canvas.scene;
    const options = tokens();
    const picker = (key, point) => {
      const field = element("label", label(key), root);
      const select = element("select", null, field);
      if (point) select.add(new Option(label("Point"), ""));
      for (const token of options) select.add(new Option(`${token.name} (${token.id})`, token.id));
      return select;
    };
    const observer = picker("Observer", false);
    const target = picker("Target", true);
    const selected = canvas.tokens.controlled.filter(token => options.includes(token));
    if (selected.length) observer.value = selected[0].id;
    const initialTarget = selected[1] ?? options.find(token => token.id !== observer.value);
    if (initialTarget) target.value = initialTarget.id;
    const coords = element("div", null, root);
    const inputs = ["X", "Y", "Elevation"].map(key => {
      const input = element("input", null, element("label", label(key), coords));
      input.type = "number";
      input.step = "any";
      return input;
    });
    const useCenter = token => {
      inputs[0].value = token?.center.x ?? 0;
      inputs[1].value = token?.center.y ?? 0;
      inputs[2].value = token?.document.elevation ?? canvas.level?.elevation?.base ?? 0;
    };
    useCenter(initialTarget ?? selected[0] ?? options[0]);
    target.addEventListener("change", () => {
      if (target.value) useCenter(options.find(token => token.id === target.value));
    });
    const run = element("button", label("Run"), root);
    run.type = "button";
    const panel = element("div", null, root);
    panel.setAttribute("aria-live", "polite");
    const reset = () => {
      coords.hidden = !!target.value;
      panel.replaceChildren();
    };
    root.addEventListener("input", reset);
    reset();
    run.addEventListener("click", () => {
      panel.replaceChildren();
      if (!game.user.isGM || !canvas.ready || scene !== canvas.scene) return;
      const resolve = id => tokens().find(token => token.id === id);
      const [x, y, elevation] = inputs.map(input => input.valueAsNumber);
      const other = resolve(target.value);
      const report = target.value && !other ? null : inspect(resolve(observer.value), other, { x, y, elevation });
      display(panel, report, !target.value);
    });
    return root;
  }

  _replaceHTML(content, container) {
    container.replaceChildren(content);
  }
}

let windowInstance;
export function registerSceneControls() {
  Hooks.on("canvasTearDown", () => {
    windowInstance?.close();
    windowInstance = null;
  });
  Hooks.on("getSceneControlButtons", controls => {
    if (!game.user.isGM) return;
    const button = {
      name: "pf1TestVision", order: 6.6, title: "PF1LIGHTING.TestVision.Title",
      icon: "fa-solid fa-eye", button: true,
      onChange() {
        if (!game.user.isGM || !canvas.ready) return;
        windowInstance ??= new TestVision();
        return windowInstance.rendered ? windowInstance.close() : windowInstance.render({ force: true });
      },
    };
    // Switching to Lighting releases controlled tokens. Offer the same window in place.
    if (controls.tokens?.tools) controls.tokens.tools.pf1TestVision = { ...button };
    if (controls.lighting?.tools) controls.lighting.tools.pf1TestVision = { ...button };
  });
}
