# Security

## Reporting a vulnerability

Send a report to [support@termsplit.com](mailto:support@termsplit.com) with "TermSplit VT security" in
the subject. Include the commit or version, the target (C library, browser module, npm package or
Blood package), the impact, and the smallest reproduction you have. Do not open a public issue for a
vulnerability. Remove real session logs, credentials and local paths from the reproduction.

The newest release gets security fixes. Older releases do not.

## What counts as a vulnerability

The engine reads bytes from programs, and those programs may be hostile. A report is a
vulnerability when a byte sequence, a sequence of calls or a crafted snapshot does one of these:

- crashes the process, or leaves the engine in a state that is memory-unsafe, in a build with
  bounds checks on (the default for Blood and for the C library);
- makes the engine allocate, queue or wait without a bound that the documentation states (see the
  limits in `blood/README.md`), so that a program that writes to a terminal can exhaust the memory or
  the time of its host;
- writes to the host something that the embedder did not allow: a clipboard, a file, a reply or an
  event that the host's configuration refuses;
- makes a restored snapshot run code, read memory outside of it or keep a bound that it does not state.

A wrong picture of the screen, a wrong width of a character or a difference from another terminal is
a bug, not a vulnerability, unless it hides text from the user or makes a host reveal data. Report it
as described in [CONTRIBUTING.md](CONTRIBUTING.md).

## Embedding guidance

- Treat all terminal bytes, string payloads (OSC, DCS and APC), hyperlinks, frame updates, images and
  snapshots as untrusted input from the program.
- Titles, folders, links, notifications and clipboard text are text that a program chose, and they can hold
  control characters. Escape them before you print them to another terminal, or put them into HTML or a
  shell command. Open a link only after the user asked for it, and only for the schemes you allow.
- Answer replies and events only for the requests that your application supports. The engine answers
  status and attribute requests itself; clipboard, window and drag-and-drop requests are events for
  the host to answer or refuse.
- Keep the scrollback bounded for untrusted programs: `Config.scrollback_rows` and
  `Config.scrollback_bytes`. Set `Config.graphics_bytes` to zero if the host does not show images.
- Use one terminal per trust domain. A terminal does not isolate its memory from another terminal in
  the same process.
- Treat snapshots as session data: they contain the text the terminal showed. Restore snapshots only
  from sources you trust.
- In the browser, run each trust domain in its own Web Worker, because terminals of one page share the
  memory of one WebAssembly module.
