import { $ } from "bun";

console.log("Hello via Bun!");
const result = await $`echo "This is executed via Bun's $ function"`.text();

console.log(result);
