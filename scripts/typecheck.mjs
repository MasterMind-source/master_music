import { modules, npm } from "./environment.mjs";

for (const module of modules) npm(["--prefix", module, "run", "typecheck"]);
