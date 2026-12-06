import { calculateTurnCost } from "../../../core/src/token-pricing.ts";
import { failed, ok, type CommandResult } from "../lib/result.ts";

/** ctrlplane cost <model> <input-tokens> <output-tokens> */
export function handleCostCommand(args: string[]): CommandResult {
  const model = args[0] || "claude-3-5-sonnet";
  const inputArg = args[1] ?? "1000";
  const outputArg = args[2] ?? "500";
  // Whole token counts only: parseInt would read "1e6" as 1 and "abc" as NaN.
  if (!/^\d+$/.test(inputArg) || !/^\d+$/.test(outputArg)) {
    return failed(
      "Usage: ctrlplane cost <model> <input-tokens> <output-tokens>  (token counts are whole numbers, e.g. 1000000)",
    );
  }
  const breakdown = calculateTurnCost({
    modelName: model,
    inputTokens: Number(inputArg),
    outputTokens: Number(outputArg),
  });
  const lines = [`Estimated Cost (${breakdown.model}): ${breakdown.formattedCost} (${breakdown.totalTokens} tokens)`];
  if (breakdown.unknownModel) {
    lines.push(`WARNING: unknown model '${breakdown.model}': no price in the catalog, estimated at the default rate.`);
  }
  return ok(lines.join("\n"));
}
