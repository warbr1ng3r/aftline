import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import renderVisitor from "@codama/renderers-js";
import { createFromRoot } from "codama";

const idl = JSON.parse(await readFile(new URL("../idl/pm_amm.json", import.meta.url), "utf8"));
const root = rootNodeFromAnchor(idl);
const program = root.program;
const instructions = new Set(["initializeMarket", "depositLiquidity", "resolveMarket", "resolveBetVault"]);
const pdas = new Set(["market", "yesMint", "noMint", "vault", "lpPosition"]);

await createFromRoot({
  ...root,
  program: {
    ...program,
    accounts: program.accounts.filter(({ name }) => name === "market"),
    instructions: program.instructions.filter(({ name }) => instructions.has(name)),
    pdas: program.pdas.filter(({ name }) => pdas.has(name)),
    definedTypes: program.definedTypes.filter(({ name }) => name === "side"),
    events: [],
    errors: [],
  },
}).accept(renderVisitor(resolve("."), {
  generatedFolder: "lib/predict-generated",
  syncPackageJson: false,
  erasableSyntax: true,
}));
