# Ginkgo for AI tools and the command line

File tools for your AI agent and your terminal: PDFs, images, spreadsheets (CSV and Excel), SQL, text and more. They run on your own computer, and your files are never uploaded.

This repository holds what those two download: the tools, the `kit` command and the MCP server. To use the same tools in a browser, go to [ginkgo.ariv24.com](https://ginkgo.ariv24.com).

You need Node 20.12 or later. There is nothing to install first, and there are no npm dependencies.

## Connect an AI agent (MCP)

Claude Code:

```sh
claude mcp add ginkgo -- npx -y -p github:Arjit24/ginkgo kit-mcp
```

Claude Desktop (`claude_desktop_config.json`), and other apps that take the same settings:

```json
{ "mcpServers": { "ginkgo": { "command": "npx", "args": ["-y", "-p", "github:Arjit24/ginkgo", "kit-mcp"] } } }
```

The agent gets a short list of tools, so it takes up little of its context:

- `find_tools`: a one-line index of the tools. Give `query` or `category` to narrow it.
- `tool_help`: one tool's options and examples.
- `run_flow`: runs one tool or several in a row, e.g. `data csv-clean | data csv-json`, on text, a file or a whole folder.
- `session_list`, `session_open`, `session_save`, `session_delete`: keep work and pick it up later, here or on the website.

Add `--full` after `kit-mcp` to list every tool on its own as well.

Short results come back in the reply. Results over 4,000 characters, and files such as PDFs, are saved to disk, and the agent gets the path and a short summary.

## Command line: `kit`

```sh
npx -y -p github:Arjit24/ginkgo kit data csv-json people.csv
```

The examples below shorten that to `kit`:

```sh
kit ls                                         # all the tools
kit help data csv-stats                        # one tool's options
kit data csv-json people.csv -o people.json
kit 'data csv-clean | data csv-stats' sales.xlsx
kit 'sql format | sql case --keywords upper' models/ -o fixed/      # every .sql file in a folder
kit 'data csv-clean | data csv-merge' shops/ -o all-shops.csv       # many files into one
```

Exit codes: 0 worked, 1 the tool failed, 2 the command was wrong, 130 cancelled. Put `--json` before the tool to get errors as JSON.

## What only works in the browser

- PDF to images, Redact a PDF and Record the screen.
- Changing or comparing images in formats other than PNG and JPEG.
- Trimming audio other than WAV.

## Licence

MIT, see [LICENSE](LICENSE). The bundled pdf-lib is also under the MIT licence, see [its own](packages/vendor/pdf-lib/LICENSE.md).
