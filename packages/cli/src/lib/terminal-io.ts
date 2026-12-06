import { createInterface } from "node:readline/promises";

export class NoTerminalError extends Error {
  constructor() {
    super("No terminal to prompt in. Pipe the key in with --api-key-stdin.");
    this.name = "NoTerminalError";
  }
}

export class PromptCancelledError extends Error {
  constructor() {
    super("Cancelled. Nothing was saved.");
    this.name = "PromptCancelledError";
  }
}

type TtyInput = NodeJS.ReadableStream & { isTTY?: boolean; setRawMode?: (on: boolean) => unknown };

export interface Choice {
  label: string;
  value: string;
}

/** The questions `ctrlplane supervisor setup` asks; a test answers them from a script. */
export interface SetupIO {
  choose: (question: string, choices: Choice[]) => Promise<string>;
  ask: (question: string) => Promise<string>;
  /** Typing is hidden and nothing is echoed per keystroke, so not even the length shows. */
  secret: (question: string) => Promise<string>;
  say: (text: string) => void;
}

export async function readToEnd(input: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of input) text += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
  return text.replace(/\r?\n$/, "");
}

function readHidden(input: TtyInput, output: NodeJS.WritableStream, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let value = "";
    output.write(prompt);
    input.setRawMode!(true);
    input.resume();
    const finish = (err?: Error) => {
      input.removeListener("data", onData);
      input.setRawMode!(false);
      input.pause();
      output.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk: Buffer | string) => {
      for (const ch of chunk.toString()) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return finish();
        if (ch === "\u0003") return finish(new PromptCancelledError());
        if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
        else value += ch;
      }
    };
    input.on("data", onData);
  });
}

export function isInteractive(
  input: TtyInput = process.stdin,
  output: { isTTY?: boolean } = process.stderr as { isTTY?: boolean },
): boolean {
  return !!input.isTTY && !!output.isTTY && typeof input.setRawMode === "function";
}

/** Prompts on stderr, so stdout stays clean for a script that reads the command's result. */
export function terminalIO(input: TtyInput = process.stdin, output: NodeJS.WritableStream = process.stderr): SetupIO {
  const line = async (question: string): Promise<string> => {
    const rl = createInterface({ input, output, terminal: true });
    try {
      return (await rl.question(question)).trim();
    } finally {
      rl.close();
    }
  };
  return {
    say: (text) => output.write(`${text}\n`),
    ask: line,
    secret: (question) => {
      if (!isInteractive(input)) return Promise.reject(new NoTerminalError());
      return readHidden(input, output, question);
    },
    choose: async (question, choices) => {
      output.write(`${question}\n`);
      choices.forEach((c, i) => output.write(`  ${i + 1}. ${c.label}\n`));
      for (let attempt = 0; attempt < 5; attempt++) {
        const answer = await line(`Choose 1-${choices.length} [1]: `);
        const n = answer === "" ? 1 : Number(answer);
        if (Number.isInteger(n) && n >= 1 && n <= choices.length) return choices[n - 1].value;
        output.write(`Type a number from 1 to ${choices.length}.\n`);
      }
      throw new PromptCancelledError();
    },
  };
}
