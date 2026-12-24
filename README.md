# btrc

Support for the language btrc in VS Code. Errors, completion, documentation, go to definition and formatting come from
the compiler itself, through its language server.

It needs `btrc-build` on the `PATH`. If it's somewhere else, put its path into the setting `btrc.command`, before `lsp`.
The colors work without it. In a folder that you haven't trusted, only the colors work.

- An error on the line that you're typing appears when you pause.
- Files are formatted when you save them. To turn that off, set `editor.formatOnSave` for `[btrc]`.
- "btrc: Restart the Language Server" starts the server again. Its messages are in the output "btrc".

## Working on the extension

`extension.js` is the whole program. It has no packages and no build step.

The words in `grammar.json` come from the language. This writes them and packs `btrc-<version>.vsix`, from a checkout of
the compiler:

```
btrc-build run tools/btrc-editor -- extension ~/Projects/btr-apps/btrc-vscode
```

`node --test` runs a session with a real server. `BTRC_EDITOR` can name another command for it, as a JSON list.
