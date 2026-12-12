import { npm } from "./environment.mjs";
import { preparationFlags, prepare } from "./setup.mjs";

try {
  const flags = preparationFlags(process.argv.slice(2));
  if (flags.has("--help")) {
    console.log("用法：npm start -- [--force] [--no-download]");
  } else {
    const env = await prepare(flags, { scope: "desktop", buildResources: false });
    npm(["--prefix", "music_desktop", "start"], { env });
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
