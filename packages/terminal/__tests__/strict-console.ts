type ConsoleLevel = "error" | "warn";
type ConsoleMatcher = string | RegExp;
type TestHook = (callback: () => void) => void;

interface ConsoleExpectation {
  level: ConsoleLevel;
  matcher: ConsoleMatcher;
  remaining: number;
}

interface ConsoleMessage {
  level: ConsoleLevel;
  text: string;
}

declare global {
  /**
   * Declares intentional console output from a negative-path test.
   *
   * Unexpected console errors and warnings fail the owning test. Prefer a
   * narrow regular expression that identifies the recovery path being tested.
   */
  var expectConsoleError: (matcher: ConsoleMatcher, count?: number) => void;
  var expectConsoleWarning: (matcher: ConsoleMatcher, count?: number) => void;
}

const expectations: ConsoleExpectation[] = [];
const unexpected: ConsoleMessage[] = [];

function renderArgument(value: unknown): string {
  if (value instanceof Error) {
    return value.stack ?? `${value.name}: ${value.message}`;
  }
  if (typeof value === "string") {
    return value;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function matches(matcher: ConsoleMatcher, text: string): boolean {
  if (typeof matcher === "string") {
    return text.includes(matcher);
  }
  matcher.lastIndex = 0;
  return matcher.test(text);
}

function capture(level: ConsoleLevel, args: unknown[]): void {
  const text = args.map(renderArgument).join(" ");
  const expectation = expectations.find(
    (candidate) =>
      candidate.level === level && candidate.remaining > 0 && matches(candidate.matcher, text),
  );

  if (expectation) {
    expectation.remaining -= 1;
    return;
  }

  unexpected.push({ level, text });
}

function expectMessage(level: ConsoleLevel, matcher: ConsoleMatcher, count = 1): void {
  if (!Number.isInteger(count) || count < 1) {
    throw new TypeError(`Expected console message count must be a positive integer, got ${count}`);
  }
  expectations.push({ level, matcher, remaining: count });
}

function matcherLabel(matcher: ConsoleMatcher): string {
  return typeof matcher === "string" ? JSON.stringify(matcher) : matcher.toString();
}

/**
 * Makes console errors and warnings test assertions instead of non-fatal CI
 * noise. Call once from each Vitest setup file.
 */
export function installStrictConsole(hooks: { beforeEach: TestHook; afterEach: TestHook }): void {
  globalThis.expectConsoleError = (matcher, count) => expectMessage("error", matcher, count);
  globalThis.expectConsoleWarning = (matcher, count) => expectMessage("warn", matcher, count);

  console.error = (...args: unknown[]) => capture("error", args);
  console.warn = (...args: unknown[]) => capture("warn", args);

  hooks.beforeEach(() => {
    expectations.length = 0;
  });

  hooks.afterEach(() => {
    const missing = expectations.filter((expectation) => expectation.remaining > 0);
    const messages = unexpected.splice(0);
    expectations.length = 0;

    if (messages.length === 0 && missing.length === 0) {
      return;
    }

    const details = [
      ...messages.map(
        (message, index) => `Unexpected console.${message.level} #${index + 1}:\n${message.text}`,
      ),
      ...missing.map(
        (expectation) =>
          `Missing console.${expectation.level} matching ${matcherLabel(expectation.matcher)} ` +
          `(${expectation.remaining} call${expectation.remaining === 1 ? "" : "s"} remaining)`,
      ),
    ];

    throw new Error(
      `${details.join("\n\n")}\n\n` +
        "Declare intentional recovery-path output with expectConsoleError(...) or " +
        "expectConsoleWarning(...).",
    );
  });
}
