// Small, deterministic scene fixture. The actual registry, contour clipping, cell
// construction and point calculations run in Node without a Foundry client.
import test from "node:test";
import { createRequire } from "node:module";
import { BUILT_IN } from "../../src/scripts/model/presets.mjs";
import { TIER, TIER_TO_DARKNESS } from "../../src/scripts/model/tiers.mjs";
import * as registry from "../../src/scripts/model/registry.mjs";
import * as areas from "../../src/scripts/model/areas.mjs";
import * as field from "../../src/scripts/model/field.mjs";

class Polygon {
  constructor(points) {
    this.points = points;
  }

  getBounds() {
    const xs = this.points.filter((_, i) => !(i % 2));
    const ys = this.points.filter((_, i) => i % 2);
    return { x: Math.min(...xs), y: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  }

  contains(x, y) {
    const p = this.points;
    let inside = false;
    for (let i = 0, j = p.length - 2; i < p.length; j = i, i += 2) {
      if ((p[i+1] > y) !== (p[j+1] > y) &&
          x < (p[j] - p[i]) * (y - p[i+1]) / (p[j+1] - p[i+1]) + p[i]) inside = !inside;
    }
    return inside;
  }
}

class Circle {
  constructor(x, y, radius) {
    Object.assign(this, { x, y, radius });
  }

  static approximateVertexDensity() { return 64; }

  toPolygon({ density = 64 } = {}) {
    const points = [];
    for (let i = 0; i < density; i++) {
      const a = 2 * Math.PI * i / density;
      points.push(this.x + this.radius * Math.cos(a), this.y + this.radius * Math.sin(a));
    }
    return new Polygon(points);
  }
}

globalThis.PIXI = { Polygon, Circle };

// Use Foundry's Clipper build via PF1_CLIPPER_PATH or a local clipper-lib@6.4.2.
// An explicit path must work. Without either, keep non-geometry tests runnable.
export function geometryTests() {
  const require = createRequire(import.meta.url);
  const file = process.env.PF1_CLIPPER_PATH;
  if (!file) {
    try {
      require.resolve("clipper-lib");
    } catch (err) {
      if (err.code !== "MODULE_NOT_FOUND") throw err;
      const skip = "Set PF1_CLIPPER_PATH to clipper.js or install clipper-lib@6.4.2";
      return (name, fn) => test(name, { skip }, fn);
    }
  }
  globalThis.ClipperLib = require(file || "clipper-lib");
  return test;
}

export function source(name, x = 0, flags = {}, { y = 0, multiplier = 1, radii = {} } = {}) {
  const preset = BUILT_IN[name];
  const config = { ...preset.light, ...radii };
  const data = { ...config, bright: config.bright * multiplier, dim: config.dim * multiplier };
  const radius = Math.max(data.bright, data.dim);
  return {
    sourceId: name + "." + x + "." + y, active: true, x, y, radius, ratio: data.bright / radius,
    negative: preset.negative, data, shape: new Circle(x, y, radius).toPolygon(),
    object: { document: { config, getFlag: () => ({ ...preset.config, ...flags }) } },
  };
}

export function scene(sources, ambient = TIER.DARK, llv = false) {
  const sky = { active: true, sourceId: "sky" };
  globalThis.canvas = {
    dimensions: { distance: 5, size: 5, sceneRect: {
      x: -500, y: -500, width: 1000, height: 1000,
      toPolygon: () => new Polygon([-500, -500, 500, -500, 500, 500, -500, 500]),
    } },
    environment: { darknessLevel: TIER_TO_DARKNESS[ambient], globalLightSource: sky },
    effects: {
      lightSources: [sky, ...sources.filter((s) => !s.negative)],
      darknessSources: sources.filter((s) => s.negative),
    },
  };
  registry.setLowLightProbe(() => llv);
  areas.invalidate();
  registry.invalidate();
  field.invalidate();
}

export function at(cells, x = 0, y = 0) {
  return cells.filter((c) => c.polygon.contains(x, y) && !c.holes?.some((h) => h.contains(x, y)));
}
