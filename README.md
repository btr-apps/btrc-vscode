# btrc

Language and debugger support for btrc in VS Code. Diagnostics, hover, go to definition, completion with documentation, signature help, references, rename, semantic tokens, formatting, test lenses, live reload, and debugging all talk directly to `btrc-editor` from the compiler.

## Setup

Install `btrc` so `btrc-editor` or `btrc-build` is on your `PATH`. If the binary lives elsewhere, set `btrc.path` to the path of `btrc-build` or `btrc-editor`. When `btrc.path` is `btrc-build` and a sibling `btrc-editor` exists next to it or on `PATH`, the extension runs `btrc-editor` directly.

Settings:

- `btrc.path` (default `"btrc-build"`): path to `btrc-build` or `btrc-editor`.
- `btrc.trace.server` (default `"off"`): set to `"messages"` or `"verbose"` to log server traffic and timings to the "btrc" output channel.

## Usage

- Both `.btrc` and `.btrd` files use the `btrc` language mode.
- Errors on the line you are editing wait for a brief pause before appearing.
- Saving formats the file in process through the language server. Set `editor.formatOnSave` to `false` for `[btrc]` to disable this.
- Click the CodeLens above a `@test` or doc comment example to run it.
- Use "btrc: Run and Reload on Save" (`btrc.live`) to run a package and patch it on save, and "btrc: Stop the Running Program" (`btrc.stopLive`) to stop it.
- Invoke `btrc.restart` to restart the language server process.
- Use the `btrc` launch configuration type in `launch.json` to debug a package through `btrc-editor dap`.

## Developing

`extension.js` is the entire extension and has no npm dependencies or build step.

To regenerate `package.json`, `grammar.json`, and `language.json` and pack `btrc-<version>.vsix`, run from a `btrc` checkout:

```sh
btrc-build run tools/btrc-editor -- extension /path/to/btrc-vscode
```

Run the test suite with:

```sh
node --test
```

Set `BTRC_EDITOR` to a JSON array (for example `["/path/to/btrc-editor"]`) or an executable path to test against a specific server binary.
