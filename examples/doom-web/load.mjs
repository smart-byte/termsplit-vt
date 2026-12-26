// For the tests: modules of the pages, read without a browser and without a server.
import { fileURLToPath } from "node:url";
import { runnerImport } from "vite";

/** A TypeScript module, by its path from this folder. */
export const load = async (file) =>
  (await runnerImport(fileURLToPath(new URL(file, import.meta.url)), { configFile: false })).module;

/** The module that the pages import as `virtual:NAME`, made by the plugin `plugin` of the build. */
export async function loadVirtual(plugin, name) {
  const { default: config } = await load("./vite.config.ts");
  const hook = config.plugins.find((candidate) => candidate.name === plugin).load;
  const context = {
    addWatchFile() {},
    error(message) {
      throw new Error(message);
    },
  };
  const code = hook.call(context, `virtual:${name}`);
  return import(`data:text/javascript,${encodeURIComponent(code)}`);
}
