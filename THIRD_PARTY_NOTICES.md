# Third-party notices

## Distribution policy

Official releases of this project contain source only. They do not include a Bun-compiled executable, VSIX, or third-party runtime. `bun run build` creates local artifacts for the user who runs it.

A local `bun build --compile` executable embeds the user's Bun runtime. Bun is MIT licensed and statically links JavaScriptCore/WebKit under LGPL-2 plus other libraries under their respective licenses. Anyone redistributing a locally compiled executable is responsible for the exact Bun version's license, source/object relinking, notice, and other redistribution requirements documented at:

https://bun.com/docs/project/license

This project does not publish those executable artifacts because its source release cannot itself satisfy obligations for every user-selected Bun build.

Development-only packages are not bundled in official releases. They include TypeScript (Apache-2.0), `bun-types` (MIT), and `@types/vscode` (MIT).

## Interoperability research

This independent implementation was informed by public behavior and interoperability research. No upstream repository is included as a vendored dependency. Pinned research revisions and the specific compatibility decisions are recorded in `docs/behavior-ledger.md`.

- [OpenAI Codex](https://github.com/openai/codex), Apache-2.0.
- [Ungate](https://github.com/orchidfiles/ungate), MIT, copyright 2026 orchidfiles.com.
- [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), MIT, copyright Luis Pater and Router-For.ME.
- [codex-cursor](https://github.com/ephraimduncan/codex-cursor), declared MIT in its package metadata.
- [cc-switch](https://github.com/farion1231/cc-switch), MIT, copyright 2025 Jason Young.

The full cc-switch MIT notice is retained because its documented Chat conversion behavior directly informed compatibility decisions:

```text
MIT License

Copyright (c) 2025 Jason Young

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
