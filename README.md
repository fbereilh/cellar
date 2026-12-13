# Cellar

[![CI](https://github.com/fbereilh/cellar/actions/workflows/ci.yml/badge.svg)](https://github.com/fbereilh/cellar/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/fbereilh/cellar)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/fbereilh/cellar)](https://github.com/fbereilh/cellar/releases)

**A Python notebook built for you and your AI agent to share.**

Run `cellar` in a project folder and a notebook opens in your browser on a live Jupyter kernel. An AI agent such as Claude Code connects to the same notebook over MCP, the Model Context Protocol. The agent adds and runs cells, and you watch the results arrive in real time. When you edit a cell, the agent is told on its next step.

Cellar saves ordinary `.ipynb` files that open in plain Jupyter. It keeps them git-clean, so re-running a notebook with the same results produces no diff.

![Cellar running a live analysis notebook: a markdown heading, Python cells, and an interactive DataFrame grid, with an outline and live variable inspector in the sidebar](docs/images/hero.png)

## Install

With Homebrew, trust the formula once, then install it:

```sh
brew trust --formula fbereilh/cellar/cellar
brew install fbereilh/cellar/cellar            # latest release
brew install --HEAD fbereilh/cellar/cellar     # or: track main
```

Cellar needs [`uv`](https://docs.astral.sh/uv/) on your `PATH`. Homebrew installs it, and Node, for you. Python 3.9 or later runs the kernel.

To update or check your version:

```sh
cellar --update
cellar --version
```

To install from a git clone, run `make setup`. [docs/SETUP.md](docs/SETUP.md) covers that path, how Cellar picks the project venv, and every environment variable.

## Quick start

```sh
cd your-project
cellar
```

Your browser opens on the folder. Click **New notebook**, or open an `.ipynb` from the sidebar. To bring in an agent, start Claude Code in the same folder. It connects through the `.mcp.json` file that Cellar writes there.

Press `Ctrl-C` to stop. Run `cellar ../other-repo` to open another folder.

## Working with agents

Cellar runs an MCP server that shares the live notebook and kernel with your browser. Claude Code finds it through `.mcp.json`. For Codex, which reads `.codex/config.toml` instead, run:

```sh
cellar harness add codex      # or: claude, or all
cellar harness list           # what Cellar manages here
cellar harness remove codex   # --strip also removes its entry
```

Cellar checks these configs on every start and repairs a missing entry. It merges into your config and leaves your other MCP servers alone. For another MCP client, register the stdio command `cellar mcp`.

The agent can read the notebook and the live kernel state, add, edit and run cells, and see the plots it draws. A kernel restart or a Cellar restart does not drop its session. A cell you hide from the agent stays out of everything it reads.

## Features

### Cells and languages

- **Cell types.** Code, Markdown, SQL, raw and chat. A raw cell holds verbatim text for another tool, such as Quarto frontmatter, and never runs. A new code cell takes the kind of the code cell above it, so a run of SQL cells stays SQL.
- **Chat cells.** Ask Claude about the notebook from inside it. Cellar sends the cells above, minus any you hid from AI, and saves the reply as markdown. A chat cell never touches the kernel. It uses your `claude` CLI login, or a separate account you sign into from the sidebar. Web search and workspace file reads are off until you turn them on in **Settings → Chat cells**, and each tool call shows as one line in the reply. **Run all** skips chat cells, because each run costs a request and replaces the answer.
- **Python, Mojo or Rust.** Pick the notebook's language from the menu at the right end of the notebook toolbar. Mojo cells run through Modular's `%%mojo` magic on the Python kernel. Each Mojo cell is its own program, but functions, structs and imports carry to later cells. Rust cells run on the [Evcxr](https://github.com/evcxr/evcxr) kernel, where variables carry from cell to cell and `:dep name = "version"` adds a crate. If a toolchain is missing, the cell shows the install command: `uv pip install max` for Mojo, `cargo install --locked evcxr_jupyter` for Rust.
- **Staleness tracking.** When you edit a Python cell, the cells that use its results are marked stale, so you know what to re-run.
- **SQL cells.** A SQL cell runs on the Databricks `spark` session and shows its result as a grid. The result is bound to `_sql_df`. Start the cell with `-- >> sales_df` to bind it to a name of your own.

### Outputs

- **Rich outputs.** matplotlib, Plotly, HTML, images and ipywidgets render inline. Double-click an image to see it at full size. Rich HTML renders in a sandboxed frame that cannot reach the app.
- **DataFrame grid.** pandas and polars frames, and pandas `Styler` output, become a sortable, filterable, paginated table. The grid comes back when you reopen the notebook. If Cellar cannot read a table with confidence, it keeps the static HTML instead.
- **Markdown with math.** `$...$` and `$$...$$` typeset with KaTeX and work offline. Links in rendered content open in a new tab, so your notebook stays put.
- **Code blocks to cells.** Every code block in a chat reply or a markdown output has a button that copies it into a new cell below. The fence language picks the cell type.
- **Run details.** Each cell shows a live clock while it runs, then when it last ran, how long it took, and whether you or an agent ran it.

### Editing and the kernel

- **One kernel per notebook.** Notebooks have separate namespaces and run in parallel. The sidebar shows each kernel's memory and opens its notebook.
- **Completion and docs.** `Tab` completes from what is live in the kernel, and `Shift-Tab` shows a function's signature and docstring. `name?` and `name??` print documentation and source, as in IPython.
- **Debugger and input.** `input()`, `getpass()`, `pdb.set_trace()` and `breakpoint()` open an input box under the cell. While pdb is paused, a panel shows Next, Step, Continue and Quit buttons, the current line and the local variables.
- **Formatting.** Format a Python cell with black, or ruff if you prefer, from its toolbar, with `f`, or for all cells at once. Turn on **Format on run** to format each cell before it runs.
- **Keyboard and selection.** Jupyter-style command and edit modes, a command palette, and multi-cell selection for moving, copying or deleting many cells at once. Every shortcut can be changed in **Settings → Keyboard shortcuts**.
- **Find.** `Ctrl-F` or `Cmd-F` searches cell source, rendered markdown and outputs, with regex. Paste a cell id to jump to that cell.
- **Long notebooks.** Cellar keeps only the cells near your view in the page, so a notebook with hundreds of cells still scrolls smoothly.

### Export

- **Export cells to a module.** Mark cells with the export toggle and name a target file. Cellar writes those cells to a `.py`, `.mojo` or `.rs` module, nbdev-style. It writes only when you ask, never on save, and never overwrites a file it did not generate.
- **nbdev projects.** Cellar reads nbdev's `#| export` and `#|default_exp` directives, so an nbdev notebook needs no re-marking. If nbdev's cleanup would erase Cellar's settings, the sidebar offers the `pyproject.toml` fix.
- **HTML export.** **Export to HTML** saves the notebook, with its rendered markdown, code and saved outputs, as one file you can share.

### Workspace and git

- **File tabs.** Open any workspace file to read or edit it. Markdown and HTML have a rendered preview. A tab updates when an agent or another editor changes the file, and your unsaved edits are never overwritten.
- **File tree.** Drag files to move them, and use cut, copy, paste and duplicate from the right-click menu.
- **Git.** Blame and diff gutters in the editor, change bars on notebook cells, and a sidebar section that shows the branch and commit each notebook's kernel runs against.
- **Code roots.** Point a notebook's kernel at another git worktree of the same repo, for example to re-run a review notebook against a pull request branch. Two notebooks can run on two checkouts at once.
- **Settings as JSON.** Edit user or project settings as JSON, like VS Code. A save with a mistake is refused with the line and reason.

### Working safely

- **Checkpoints.** Snapshot the notebook before a risky agent change and roll back.
- **Hide a cell from your agent.** The cell keeps running and stays on screen, but agents and chat cells never see it.
- **Copy input or output.** Each cell has buttons to copy its source, or its output as text. A DataFrame copies as a table you can paste into a spreadsheet.

<p align="center">
  <img src="docs/images/dataframe-grid.png" width="49%" alt="A pandas DataFrame rendered as Cellar's interactive grid, sorted by a column, with dtype headers, a filter box, and pagination">
  <img src="docs/images/revenue-plot.png" width="49%" alt="A matplotlib line chart rendered inline in a Cellar notebook, showing quarterly revenue by region">
</p>

Design notes on each feature are in [docs/dev-notes](docs/dev-notes/).

## Databricks

Open the sidebar's **Databricks** section, pick a profile and a cluster, and click **Connect**. Cellar binds `spark` and a `WorkspaceClient` as `w` into the kernel. You get a Unity Catalog browser, SQL cells that run on that session, and an upload of the open notebook to your workspace folder. Auth uses the profiles in `~/.databrickscfg`.

Agents can query the connection and restore a dropped session. They never start compute or sign you in. See [Databricks in SETUP.md](docs/SETUP.md#databricks).

## Run with Docker

The Docker image needs nothing else on the host. It ships a pinned kernel environment, so every run is identical. Run it from the project folder:

```sh
docker run --rm --init -v "$PWD":/workspace -p 8888:8888 -p 39587:39587 ghcr.io/fbereilh/cellar:latest
```

Open http://localhost:8888. Your folder is mounted at `/workspace`. Agents connect over HTTP at http://localhost:39587/mcp.

To build it yourself, run `docker build -t cellar .` in a clone, or `docker compose up --build`. To change the kernel packages, edit [`docker/kernel-requirements.txt`](docker/kernel-requirements.txt) and rebuild, or mount a requirements file and set `CELLAR_REQUIREMENTS` to its path.

Before you use it, know these limits:

- **Single user only.** Cellar has no login. Do not expose the ports beyond `localhost`.
- **No chat cells.** The image ships no `claude` CLI.
- **Databricks** needs `~/.databrickscfg` mounted read-only: `-v "$HOME/.databrickscfg":/home/cellar/.databrickscfg:ro`. A PAT profile works best, because OAuth's browser sign-in is awkward in a container.
- **On Linux**, files are written as uid 1000. Add `--user "$(id -u):$(id -g)"` if your user differs.
- The kernel uses the image's environment, not a host `.venv`. Set `-e CELLAR_VENV=/workspace/.venv` to use your own.

## Uninstall

```sh
brew uninstall cellar
brew autoremove
```

`brew autoremove` removes only dependencies that nothing else needs. To also remove Cellar's cached environment, settings and chat sign-ins, run `rm -rf ~/.cellar` and `brew untap fbereilh/cellar`. Your projects, their `.venv` folders and your terminal's `claude` login stay untouched. For Docker, run `docker rmi` on the image.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for dev setup, tests and conventions, and read the [Code of Conduct](CODE_OF_CONDUCT.md). Report security issues privately through [SECURITY.md](SECURITY.md). Each release's changes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE). Notices for ported editor syntax palettes are in [THIRD-PARTY.md](THIRD-PARTY.md).
