/**
 * Console entry points into `spike/`, loaded on first use.
 *
 * The harnesses and readouts under `spike/` are console tools, so no client loads them at startup.
 * Each entry imports its file on first call. Until that file has loaded a call returns a promise of
 * its result; after that, calls are synchronous and return the result itself.
 */

/** Loaded modules, or the pending import, by path. */
const modules = new Map();

/** Import a `spike/` file once. A failed import is forgotten, so the next call retries. */
function load(path) {
  let entry = modules.get(path);
  if (!entry) {
    entry = import(path).then(
      (module) => {
        modules.set(path, module);
        return module;
      },
      (error) => {
        modules.delete(path);
        throw error;
      }
    );
    modules.set(path, entry);
  }
  return entry;
}

/**
 * Entry points into one `spike/` file.
 *
 * @param {string} path - Relative to this file, e.g. `"./spike/probe.mjs"`
 * @returns {(name: string) => (...args: unknown[]) => unknown} Wraps one export by name
 */
export function spikeFile(path) {
  return (name) => (...args) => {
    const entry = modules.get(path);
    if (entry && !(entry instanceof Promise)) return entry[name](...args);
    return load(path).then((module) => module[name](...args));
  };
}
