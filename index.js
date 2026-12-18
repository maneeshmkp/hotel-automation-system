import "dotenv/config";
import { pathToFileURL } from "node:url";
import { createHotelAutomation } from "./src/hotel.js";
import { log } from "./src/utils/log.js";

export { createHotelAutomation };

async function main() {
  const hotel = createHotelAutomation();
  await hotel.start();
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  main().catch((error) => {
    log("Hotel automation stopped because startup failed.", error.message);
    process.exitCode = 1;
  });
}
