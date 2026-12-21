import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const fileName = "vocal-capture-worklet.js";
const source = fileURLToPath(new URL(`./src/${fileName}`, import.meta.url));

// Load the standalone processor with audioWorklet.addModule(
// new URL("./vocal-capture-worklet.js", document.baseURI).href) beside index.html.
export default defineConfig({
  plugins: [{
    name: "vocal-capture-worklet",
    apply: "build",
    buildStart() {
      if (!existsSync(source)) return;
      this.addWatchFile(source);
      this.emitFile({ type: "asset", fileName, source: readFileSync(source) });
    },
  }],
});
